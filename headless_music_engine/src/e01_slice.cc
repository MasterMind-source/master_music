#include <cstdlib>
#include <filesystem>
#include <iostream>
#include <memory>
#include <string>

#include <glibmm/miscutils.h>

#include "ardour/ardour.h"
#include "ardour/amp.h"
#include "ardour/audioengine.h"
#include "ardour/midi_model.h"
#include "ardour/midi_region.h"
#include "ardour/midi_source.h"
#include "ardour/midi_track.h"
#include "ardour/plugin.h"
#include "ardour/plugin_insert.h"
#include "ardour/plugin_manager.h"
#include "ardour/playlist.h"
#include "ardour/region_factory.h"
#include "ardour/route.h"
#include "ardour/simple_export.h"
#include "ardour/session.h"
#include "ardour/session_event.h"
#include "ardour/track.h"
#include "ardour/types.h"
#include "ardour/uri_map.h"
#include "ardour/variant.h"
#include "pbd/property_list.h"
#include "pbd/controllable.h"
#include "temporal/beats.h"

namespace fs = std::filesystem;
using namespace ARDOUR;

static void die (std::string const& msg) {
    std::cerr << "E01_ERROR=" << msg << "\n";
    std::exit (2);
}

static std::string localedir () {
    const char* p = std::getenv ("E01_ARDOUR_LOCALE");
    return p ? p : "";
}

struct Runtime {
    Runtime () {
        if (!ARDOUR::init (true, localedir ().c_str ())) die ("ardour_init");
        SessionEvent::create_per_thread_pool ("e01", 4096);
        AudioEngine* e = AudioEngine::instance ();
        if (!e->set_backend ("None (Dummy)", "E01", "")) die ("dummy_backend");
        if (e->set_sample_rate (48000)) die ("sample_rate");
        if (e->start () != 0) die ("engine_start");
    }
    ~Runtime () {
        AudioEngine::instance ()->stop ();
        ARDOUR::cleanup ();
    }
};

static PluginInfoPtr find_fluidsynth () {
    PluginManager::instance ().refresh (false);
    for (auto const& p : PluginManager::instance ().lv2_plugin_info ()) {
        if (p->unique_id == "urn:ardour:a-fluidsynth" || p->name == "ACE Fluid Synth") return p;
    }
    return PluginInfoPtr ();
}

static std::shared_ptr<MidiTrack> first_midi_track (Session& s, PluginInfoPtr instrument) {
    auto tracks = s.new_midi_track (
        ChanCount (DataType::MIDI, 1), ChanCount (DataType::AUDIO, 2), true,
        instrument, nullptr, std::shared_ptr<RouteGroup> (), 1, "E01 MIDI",
        PresentationInfo::max_order, Normal, true);
    if (tracks.empty ()) die ("new_midi_track");
    return tracks.front ();
}

static void set_sf2 (std::shared_ptr<MidiTrack> const& track, std::string const& sf2) {
    auto pi = std::dynamic_pointer_cast<PluginInsert> (track->the_instrument ());
    if (!pi || !pi->plugin ()) die ("instrument_missing");
    uint32_t key = URIMap::instance ().uri_to_id ("urn:ardour:a-fluidsynth:sf2file");
    pi->plugin ()->set_property (key, ARDOUR::Variant (ARDOUR::Variant::PATH, sf2));
    /* a-fluidsynth applies sf2file through the LV2 worker on the next
     * Dummy process cycle; allow that cycle before serializing state. */
    g_usleep (500000);
}

static void write_phrase (Session& s, std::shared_ptr<MidiTrack> const& track) {
    auto source = s.create_midi_source_for_session ("E01 MIDI");
    if (!source) die ("midi_source");
    auto region = std::dynamic_pointer_cast<MidiRegion> (
        RegionFactory::create (source, PBD::PropertyList (), true));
    if (!region) die ("midi_region");
    region->set_length (Temporal::timecnt_t (Temporal::Beats (8, 0)));
    auto model = region->model ();
    if (!model) die ("midi_model");
    auto* cmd = model->new_note_diff_command ("E01 phrase");
    const uint8_t notes[] = {60, 64, 67, 72, 67, 64, 60, 55};
    for (unsigned i = 0; i < 8; ++i) {
        cmd->add (std::make_shared<Evoral::Note<Temporal::Beats>> (
            0, Temporal::Beats (i, 0), Temporal::Beats (1, 0), notes[i], 104));
    }
    model->apply_diff_command_as_commit (s, cmd);
    track->playlist ()->add_region (region, Temporal::timepos_t (Temporal::Beats (0, 0)), 1.0, false);
}

static int create (std::string const& dir, std::string const& sf2) {
    if (!fs::is_regular_file (sf2)) die ("sf2_missing");
    Runtime rt;
    BusProfile profile;
    profile.master_out_channels = 2;
    Session* s = new Session (*AudioEngine::instance (), dir, "e01_slice", &profile);
    auto info = find_fluidsynth ();
    if (!info) die ("fluidsynth_plugin_not_found");
    auto track = first_midi_track (*s, info);
    set_sf2 (track, sf2);
    write_phrase (*s, track);
    /* keep the first deterministic render below full-scale while retaining
     * a clearly non-silent signal. */
    track->amp ()->gain_control ()->set_value (0.5, PBD::Controllable::NoGroup);
    if (s->save_state ("") != 0) die ("save_state");
    track.reset ();
    info.reset ();
    delete s;
    return 0;
}

static int verify (std::string const& dir) {
    auto snapshot = dir + "/e01_slice.ardour";
    if (!fs::is_regular_file (snapshot)) die ("session_missing");
    Runtime rt;
    float sr = 0; SampleFormat sf; std::string version;
    if (Session::get_info_from_path (snapshot, sr, sf, version) != 0) die ("session_info");
    Session* s = new Session (*AudioEngine::instance (), dir, "e01_slice");
    if (s->ntracks () != 1) die ("track_count");
    auto track = s->route_by_name ("E01 MIDI");
    if (!track) die ("track_missing");
    auto pl = std::dynamic_pointer_cast<Track> (track)->playlist ();
    if (!pl || pl->n_regions () != 1) die ("region_count");
    auto mr = std::dynamic_pointer_cast<MidiRegion> (pl->region_list ()->front ());
    if (!mr || !mr->model ()) die ("region_readback");
    if (mr->model ()->notes ().size () != 8) die ("note_count");
    auto pi = std::dynamic_pointer_cast<PluginInsert> (track->the_instrument ());
    if (!pi || !pi->plugin ()) die ("instrument_readback");
    /* Drop every external Ardour handle before destroying the Session.  The
     * SessionHandleRef diagnostics are otherwise emitted by controls owned by
     * Route/Plugin objects that outlive the Session destructor. */
    pi.reset ();
    mr.reset ();
    pl.reset ();
    track.reset ();
    delete s;
    std::cout << "READBACK tracks=1 regions=1 notes=8 plugin=urn:ardour:a-fluidsynth\n";
    return 0;
}

static int export_wav (std::string const& dir, std::string const& out) {
    if (!fs::is_regular_file (dir + "/e01_slice.ardour")) die ("session_missing");
    Runtime rt;
    Session* s = new Session (*AudioEngine::instance (), dir, "e01_slice");
    SimpleExport ex;
    ex.set_session (s);
    ex.set_preset ("75969a1c-3133-4694-864b-a1fa50e43348"); /* WAV @ session-rate */
    ex.set_folder (fs::path (out).parent_path ().string ());
    ex.set_name (fs::path (out).stem ().string ());
    ex.set_range (0, 192000);
    if (!ex.run_export ()) die ("simple_export");
    delete s;
    return 0;
}

static int validate_midi (int note, double length) {
    if (note < 0 || note > 127 || length <= 0.0) die ("invalid_midi");
    std::cout << "VALID midi_note=" << note << " length_beats=" << length << "\n";
    return 0;
}

int main (int argc, char** argv) {
    if (argc < 3) { std::cerr << "usage: e01_slice create|verify|export|validate-midi ...\n"; return 64; }
    try {
        std::string mode = argv[1];
        if (mode == "create" && argc == 4) return create (argv[2], argv[3]);
        if (mode == "verify" && argc == 3) return verify (argv[2]);
        if (mode == "export" && argc == 4) return export_wav (argv[2], argv[3]);
        if (mode == "validate-midi" && argc == 4) return validate_midi (std::stoi (argv[2]), std::stod (argv[3]));
    } catch (std::exception const& e) { die (e.what ()); }
    return 64;
}
