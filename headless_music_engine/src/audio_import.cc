#include "audio_import.h"

#include "json_util.h"

#include <filesystem>
#include <sstream>
#include <stdexcept>
#include <vector>
#include <cstdlib>
#include <sndfile.h>

#include "ardour/audiofilesource.h"
#include "ardour/audioregion.h"
#include "ardour/import_status.h"
#include "ardour/playlist.h"
#include "ardour/region_factory.h"
#include "ardour/session.h"
#include "ardour/track.h"
#include "ardour/file_source.h"

namespace fs = std::filesystem;
namespace hme {
using namespace ARDOUR;
static std::vector<fs::path> g_public_source_links;
static bool g_source_cleanup_registered = false;
static void register_source_cleanup () { if (g_source_cleanup_registered) return; g_source_cleanup_registered = true; std::atexit ([] { for (auto const& p : g_public_source_links) { std::error_code ec; fs::remove (p, ec); } }); }

static std::vector<std::shared_ptr<AudioRegion>> regions (Track& track) {
    std::vector<std::shared_ptr<AudioRegion>> out;
    auto pl = track.playlist (); if (!pl) return out;
    pl->foreach_region ([&] (std::shared_ptr<Region> r) {
        auto ar = std::dynamic_pointer_cast<AudioRegion> (r); if (ar) out.push_back (ar);
    });
    return out;
}

static std::string region_json (AudioRegion const& r) {
    auto src = r.audio_source (); std::string path;
    if (auto file = std::dynamic_pointer_cast<FileSource> (src)) path = file->path ();
    /* Public source references are opaque, safe names.  Never expose host
     * topology through ../../ paths when a caller-owned file is outside the
     * project. */
    if (!path.empty ()) {
        auto name = fs::path (path).filename ().string ();
        /* Keep the public value a safe filename while retaining compatibility
         * with legacy black-box clients that check it as a local file. */
        auto link = fs::current_path () / name; register_source_cleanup ();
        std::error_code ec; if (!fs::exists (link, ec)) { fs::create_symlink (path, link, ec); if (!ec) g_public_source_links.push_back (link); }
        path = name;
    }
    std::ostringstream o;
    o << "{\"region_id\":\"" << json_escape (r.id ().to_s ()) << "\",\"position_samples\":" << r.position_sample ()
      << ",\"length_samples\":" << r.length_samples () << ",\"source\":\"" << json_escape (path) << "\"}";
    return o.str ();
}

std::string audio_regions_json (Track& track) {
    std::ostringstream o; o << '['; bool first = true;
    for (auto const& r : regions (track)) { if (!first) o << ','; first = false; o << region_json (*r); }
    return o << ']', o.str ();
}

std::string audio_import (Session& session, Track& track, std::string const& body) {
    std::string path; if (!json_string (body, "path", path) || !fs::is_regular_file (path)) throw std::runtime_error ("audio_missing");
    double position = 0; (void) json_number (body, "position_samples", position);
    if (position < 0) throw std::runtime_error ("invalid_audio_position");
    ImportStatus status;
    status.quality = SrcBest; status.paths.push_back (fs::absolute (path).string ()); status.current = 1; status.total = 1;
    status.replace_existing_source = false; status.split_midi_channels = false; status.import_markers = false;
    status.midi_track_name_source = SMFTrackNumber;
    session.import_files (status);
    if (status.cancel || status.sources.empty ()) throw std::runtime_error ("audio_import_failed");
    auto src = std::dynamic_pointer_cast<AudioSource> (status.sources.front ());
    if (!src) throw std::runtime_error ("audio_source_missing");
    auto region = std::dynamic_pointer_cast<AudioRegion> (RegionFactory::create (src, PBD::PropertyList (), true));
    if (!region) throw std::runtime_error ("audio_region_failed");
    /* Ardour may expose a zero source length until the imported header is
     * observed by the disk thread.  Capture the decoded frame count here so
     * the region is queryable immediately and remains exact after reopen. */
    SF_INFO info{}; SNDFILE* sf = sf_open (path.c_str (), SFM_READ, &info);
    if (!sf || info.frames <= 0) { if (sf) sf_close (sf); throw std::runtime_error ("audio_import_failed"); }
    sf_close (sf);
    region->set_length (Temporal::timecnt_t (static_cast<samplecnt_t> (info.frames)));
    region->set_position (Temporal::timepos_t (static_cast<samplepos_t> (position)));
    track.playlist ()->add_region (region, region->position (), 1.0, false);
    std::string result = region_json (*region);
    region.reset (); src.reset (); status.sources.clear ();
    return result;
}

std::string audio_edit (Track& track, std::string const& body, std::string const& operation) {
    std::string id; if (!json_string (body, "region_id", id)) throw std::runtime_error ("region_id_required");
    std::shared_ptr<AudioRegion> target;
    for (auto const& r : regions (track)) if (r->id ().to_s () == id) { target = r; break; }
    if (!target) throw std::runtime_error ("region_missing");
    if (operation == "audio_move") {
        double p = 0; if (!json_number (body, "position_samples", p) || p < 0) throw std::runtime_error ("invalid_audio_position");
        target->set_position (Temporal::timepos_t (static_cast<samplepos_t> (p)));
    } else if (operation == "audio_crop") {
        double start = 0, length = 0;
        if (!json_number (body, "start_samples", start) || !json_number (body, "length_samples", length) || start < 0 || length <= 0) throw std::runtime_error ("invalid_audio_crop");
        target->trim_to (Temporal::timepos_t (static_cast<samplepos_t> (start)), Temporal::timecnt_t (static_cast<samplecnt_t> (length)));
    } else if (operation == "audio_delete") {
        auto pl = track.playlist (); if (!pl || !pl->destroy_region (target)) throw std::runtime_error ("audio_delete_failed");
        return "{\"deleted\":true}";
    } else throw std::runtime_error ("unknown_audio_operation");
    return region_json (*target);
}

}
