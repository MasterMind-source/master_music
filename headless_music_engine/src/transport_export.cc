#include "transport_export.h"

#include "midi_region_time.h"

#include <algorithm>
#include <cstdint>
#include <cmath>
#include <fstream>
#include <stdexcept>
#include <tuple>
#include <vector>

#include "ardour/midi_model.h"
#include "ardour/parameter_types.h"
#include "ardour/midi_region.h"
#include "ardour/playlist.h"
#include "ardour/session.h"
#include "ardour/track.h"
#include "evoral/Note.h"
#include "temporal/beats.h"

namespace hme {
using namespace ARDOUR;

static uint32_t be32 (uint32_t v) { return ((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >> 8) & 0xff00) | ((v >> 24) & 0xff); }
static uint16_t be16 (uint16_t v) { return static_cast<uint16_t> ((v >> 8) | (v << 8)); }
static void put_vlq (std::vector<uint8_t>& out, uint32_t value) { uint8_t b[5]; int n = 0; b[n++] = value & 0x7f; while ((value >>= 7) != 0) b[n++] = static_cast<uint8_t> ((value & 0x7f) | 0x80); while (n--) out.push_back (b[n]); }


struct Ev { uint32_t tick; uint8_t status; uint8_t data; uint8_t velocity; };

void export_midi (Session& session, std::string const& path, double bpm) {
    std::vector<Ev> events;
    auto tracks = session.get_tracks ();
    for (auto const& route : *tracks) {
        auto track = std::dynamic_pointer_cast<Track> (route); if (!track || track->data_type () != DataType::MIDI) continue;
        auto pl = track->playlist (); if (!pl) continue;
        pl->foreach_region ([&] (std::shared_ptr<Region> raw) {
            auto region = std::dynamic_pointer_cast<MidiRegion> (raw); if (!region || !region->model ()) return;
            MidiRegionTime time(*region);
            for (auto const& n : region->model ()->notes ()) {
                int64_t start, end;
                if (!time.project(n->time().to_ticks(), n->end_time().to_ticks(), start, end)) continue;
                if (start < 0 || end > UINT32_MAX) throw std::runtime_error("midi_export_failed");
                events.push_back ({static_cast<uint32_t>(start), static_cast<uint8_t> (0x90 | (n->channel () & 0x0f)), n->note (), n->velocity ()});
                events.push_back ({static_cast<uint32_t>(end), static_cast<uint8_t> (0x80 | (n->channel () & 0x0f)), n->note (), 0});
            }
            for (auto const& [parameter, control] : region->model()->controls()) {
                if (parameter.type() != MidiCCAutomation || !control || !control->list()) continue;
                for (auto const* point : *control->list()) {
                    if (!point || !time.contains(point->when.beats().to_ticks())) continue;
                    auto tick = time.to_timeline(point->when.beats().to_ticks());
                    if (tick < 0 || tick > UINT32_MAX) throw std::runtime_error("midi_export_failed");
                    events.push_back({static_cast<uint32_t>(tick), static_cast<uint8_t>(0xb0 | parameter.channel()),
                                      static_cast<uint8_t>(parameter.id()), static_cast<uint8_t>(std::lround(point->value))});
                }
            }
        });
    }
    std::stable_sort(events.begin(), events.end(), [](Ev const& a, Ev const& b) {
        if (a.tick != b.tick) return a.tick < b.tick;
        auto order = [](uint8_t status) { return (status & 0xf0) == 0x90 ? 1 : 0; };
        return order(a.status) < order(b.status);
    });
    std::vector<uint8_t> track;
    put_vlq (track, 0); track.insert (track.end (), {0xff, 0x51, 0x03, static_cast<uint8_t> ((static_cast<uint32_t> (60000000.0 / std::max (1.0, bpm)) >> 16) & 0xff), static_cast<uint8_t> ((static_cast<uint32_t> (60000000.0 / std::max (1.0, bpm)) >> 8) & 0xff), static_cast<uint8_t> (static_cast<uint32_t> (60000000.0 / std::max (1.0, bpm)) & 0xff)});
    uint32_t prev = 0;
    for (auto const& e : events) {
        if (e.tick - prev > 0x0fffffff) throw std::runtime_error("midi_export_failed");
        put_vlq(track, e.tick - prev);
        prev = e.tick;
        track.insert(track.end(), {e.status, e.data, e.velocity});
    }
    put_vlq (track, 0); track.insert (track.end (), {0xff, 0x2f, 0x00});
    std::ofstream out (path, std::ios::binary | std::ios::trunc); if (!out) throw std::runtime_error ("midi_export_open_failed");
    const uint32_t len = be32 (static_cast<uint32_t> (track.size ())); const uint16_t fmt = be16 (1), ntr = be16 (1), div = be16 (Temporal::Beats::PPQN);
    out.write ("MThd", 4); const uint32_t hlen = be32 (6); out.write (reinterpret_cast<char const*> (&hlen), 4); out.write (reinterpret_cast<char const*> (&fmt), 2); out.write (reinterpret_cast<char const*> (&ntr), 2); out.write (reinterpret_cast<char const*> (&div), 2); out.write ("MTrk", 4); out.write (reinterpret_cast<char const*> (&len), 4); out.write (reinterpret_cast<char const*> (track.data ()), static_cast<std::streamsize> (track.size ())); if (!out) throw std::runtime_error ("midi_export_failed");
}

}
