#include "midi_edit.h"

#include "json_util.h"
#include "midi_region_time.h"

#include <algorithm>
#include <cmath>
#include <iomanip>
#include <limits>
#include <map>
#include <memory>
#include <set>
#include <sstream>
#include <stdexcept>

#include "ardour/midi_model.h"
#include "ardour/midi_source.h"
#include "ardour/parameter_types.h"
#include "ardour/playlist.h"
#include "ardour/region_factory.h"
#include "ardour/session.h"
#include "ardour/track.h"

namespace hme {
using namespace ARDOUR;
using Temporal::Beats;

static double as_beats(int64_t ticks) { return static_cast<double>(ticks) / Beats::PPQN; }

static double required_number(std::string const& body, char const* key, char const* error) {
    double value;
    if (!json_number(body, key, value)) throw std::runtime_error(error);
    return value;
}

static int midi_integer(std::string const& body, char const* key, int max, char const* error) {
    double value = required_number(body, key, error);
    if (value < 0 || value > max || std::trunc(value) != value) throw std::runtime_error(error);
    return static_cast<int>(value);
}

static int64_t beat_ticks(double value, char const* error) {
    if (!std::isfinite(value) || value < 0 || value > as_beats(std::numeric_limits<Beats>::max().to_ticks()))
        throw std::runtime_error(error);
    return Beats::from_double(value).to_ticks();
}

struct ParsedNote {
    int pitch = 0, velocity = 0, channel = 0;
    bool channel_set = false;
    int64_t start = 0, length = 0;
    Evoral::event_id_t id = -1;
    std::string action;
};

struct ParsedCC { int controller, value, channel; int64_t beat; };

static ParsedNote parse_note(std::string const& raw, bool range_replace, int default_channel) {
    ParsedNote note;
    std::string field;
    if (json_raw(raw, "action", field) && !json_string(raw, "action", note.action))
        throw std::runtime_error("invalid_note_action");
    if (!note.action.empty() && note.action != "add" &&
        (range_replace || (note.action != "update" && note.action != "delete")))
        throw std::runtime_error("invalid_note_action");
    if (json_raw(raw, "note_id", field))
        note.id = midi_integer(raw, "note_id", std::numeric_limits<Evoral::event_id_t>::max(), "invalid_note_id");
    if ((note.action == "update" || note.action == "delete") && note.id < 0)
        throw std::runtime_error("note_id_required");
    if (note.action == "delete") return note;

    note.pitch = midi_integer(raw, "pitch", 127, "invalid_pitch");
    note.velocity = midi_integer(raw, "velocity", 127, "invalid_velocity");
    note.channel_set = json_raw(raw, "channel", field);
    note.channel = note.channel_set ? midi_integer(raw, "channel", 15, "invalid_channel") : default_channel;
    note.start = beat_ticks(required_number(raw, "start", "invalid_note_time"), "invalid_note_time");
    note.length = beat_ticks(required_number(raw, "length", "invalid_note_time"), "invalid_note_time");
    if (note.length == 0 || note.start + note.length > std::numeric_limits<Beats>::max().to_ticks())
        throw std::runtime_error("invalid_note_time");
    return note;
}

static std::vector<std::string> array_items(std::string const& body, char const* key, std::string const& raw, char const* error) {
    if (!json_is_array(body, key)) throw std::runtime_error(error);
    auto values = json_array_values(raw);
    for (auto const& value : values) if (!json_valid_object(value)) throw std::runtime_error(error);
    return values;
}

static ParsedCC parse_cc(std::string const& item, int default_channel) {
    std::string raw;
    auto beat_key = json_raw(item, "beat", raw) ? "beat" : "start";
    return {midi_integer(item, "controller", 127, "invalid_cc"),
            midi_integer(item, "value", 127, "invalid_cc"),
            json_raw(item, "channel", raw) ? midi_integer(item, "channel", 15, "invalid_cc") : default_channel,
            beat_ticks(required_number(item, beat_key, "invalid_cc"), "invalid_cc")};
}

static std::vector<std::shared_ptr<MidiRegion>> regions (Track& track) {
    std::vector<std::shared_ptr<MidiRegion>> out;
    auto pl = track.playlist (); if (!pl) return out;
    pl->foreach_region ([&] (std::shared_ptr<Region> r) {
        auto mr = std::dynamic_pointer_cast<MidiRegion> (r); if (mr) out.push_back (mr);
    });
    return out;
}

static std::shared_ptr<MidiRegion> ensure_region (Session& session, Track& track) {
    auto rs = regions (track); if (!rs.empty ()) return rs.front ();
    auto source = session.create_midi_source_for_session (track.name ());
    if (!source) throw std::runtime_error ("midi_source");
    auto region = std::dynamic_pointer_cast<MidiRegion> (RegionFactory::create (source, PBD::PropertyList (), true));
    if (!region) throw std::runtime_error ("midi_region");
    region->set_length (Temporal::timecnt_t (Temporal::Beats (4, 0)));
    track.playlist ()->add_region (region, Temporal::timepos_t (Temporal::Beats (0, 0)), 1.0, false);
    source.reset ();
    return region;
}

template<class Visit>
static void visit_notes(Track& track, Visit visit) {
    for (auto const& region : regions(track)) {
        auto model = region->model();
        if (!model) continue;
        MidiRegionTime time(*region);
        for (auto const& note : model->notes()) {
            int64_t start, end;
            if (time.project(note->time().to_ticks(), note->end_time().to_ticks(), start, end))
                visit(*note, start, end);
        }
    }
}

template<class Visit>
static void visit_ccs(Track& track, Visit visit) {
    for (auto const& region : regions(track)) {
        auto model = region->model();
        if (!model) continue;
        MidiRegionTime time(*region);
        for (auto const& [parameter, control] : model->controls()) {
            if (parameter.type() != MidiCCAutomation || !control || !control->list()) continue;
            for (auto const* point : *control->list()) {
                if (point && time.contains(point->when.beats().to_ticks()))
                    visit(parameter, *point, time.to_timeline(point->when.beats().to_ticks()));
            }
        }
    }
}

std::string midi_regions_json(Track& track) {
    std::ostringstream out;
    out << std::setprecision(15) << '[';
    bool first = true;
    visit_notes(track, [&](auto const& note, int64_t start, int64_t end) {
        if (!first) out << ',';
        first = false;
        out << "{\"note_id\":" << note.id() << ",\"pitch\":" << int(note.note())
            << ",\"start\":" << as_beats(start) << ",\"length\":" << as_beats(end - start)
            << ",\"velocity\":" << int(note.velocity()) << ",\"channel\":" << int(note.channel()) << '}';
    });
    out << ']';
    return out.str();
}

std::string midi_cc_json(Track& track) {
    std::ostringstream out;
    out << std::setprecision(15) << '[';
    bool first = true;
    visit_ccs(track, [&](auto const& parameter, auto const& point, int64_t beat) {
        if (!first) out << ',';
        first = false;
        out << "{\"controller\":" << parameter.id() << ",\"channel\":" << int(parameter.channel())
            << ",\"beat\":" << as_beats(beat) << ",\"value\":" << std::lround(point.value) << '}';
    });
    out << ']';
    return out.str();
}

std::string midi_summary_fields(Track& track) {
    size_t note_count = 0, cc_count = 0;
    int64_t first = std::numeric_limits<int64_t>::max(), last = 0;
    visit_notes(track, [&](auto const&, int64_t start, int64_t end) {
        ++note_count;
        first = std::min(first, start);
        last = std::max(last, end);
    });
    visit_ccs(track, [&](auto const&, auto const&, int64_t) { ++cc_count; });
    std::ostringstream out;
    out << std::setprecision(15) << ",\"note_count\":" << note_count << ",\"cc_count\":" << cc_count << ",\"beat_range\":";
    if (note_count) out << "{\"start\":" << as_beats(first) << ",\"end\":" << as_beats(last) << '}';
    else out << "null";
    return out.str();
}

struct NoteChange {
    std::shared_ptr<MidiRegion> region;
    MidiModel::NotePtr note;
    ParsedNote input;
    int64_t start = 0;
};

static std::shared_ptr<MidiRegion> region_for_event(
    std::vector<std::shared_ptr<MidiRegion>> const& available, int64_t start, int64_t end, char const* error)
{
    std::shared_ptr<MidiRegion> extend;
    for (auto const& region : available) {
        MidiRegionTime time(*region);
        if (!region->model() || start < time.position || time.to_source(end) > std::numeric_limits<Beats>::max().to_ticks()) continue;
        if (end <= time.position + time.length) return region;
        if (time.source_start == 0 && (!extend || region->position() > extend->position())) extend = region;
    }
    if (extend) return extend;
    throw std::runtime_error(error);
}

MidiEditResult midi_edit(Session& session, Track& track, std::string const& body, bool range_replace, int default_channel) {
    int64_t start = 0, end = 0;
    if (range_replace) {
        const double requested_start = required_number(body, "start", "invalid_range");
        const double requested_end = required_number(body, "end", "invalid_range");
        start = beat_ticks(requested_start, "invalid_range");
        end = beat_ticks(requested_end, "invalid_range");
        if (end <= start) throw std::runtime_error("invalid_range");
    }

    std::string raw_notes, raw_cc;
    const bool has_notes = json_raw(body, "notes", raw_notes);
    const char* cc_key = json_raw(body, "cc", raw_cc) ? "cc" : "control_changes";
    const bool has_cc = json_raw(body, cc_key, raw_cc);
    std::vector<ParsedNote> notes;
    std::vector<ParsedCC> ccs;
    if (has_notes) {
        for (auto const& raw : array_items(body, "notes", raw_notes, "invalid_notes")) {
            auto note = parse_note(raw, range_replace, default_channel);
            if (range_replace && (note.start < start || note.start + note.length > end))
                throw std::runtime_error("note_outside_range");
            notes.push_back(std::move(note));
        }
    }
    if (has_cc) {
        for (auto const& raw : array_items(body, cc_key, raw_cc, "invalid_cc")) {
            auto cc = parse_cc(raw, default_channel);
            if (range_replace && (cc.beat < start || cc.beat >= end)) throw std::runtime_error("invalid_cc_outside_range");
            if (cc.beat >= std::numeric_limits<Beats>::max().to_ticks()) throw std::runtime_error("invalid_cc");
            ccs.push_back(cc);
        }
    }

    auto available = regions(track);
    if (available.empty() && (!notes.empty() || !ccs.empty())) {
        for (auto const& note : notes) if (note.id >= 0 && note.action != "add" && !note.action.empty()) throw std::runtime_error("note_missing");
        available.push_back(ensure_region(session, track));
    } else if (available.empty() && !range_replace) {
        throw std::runtime_error("midi_region_missing");
    }

    std::vector<NoteChange> changes;
    for (auto const& note : notes) {
        if (note.action == "delete" || note.action == "update") {
            auto region = std::find_if(available.begin(), available.end(), [&](auto const& r) {
                return r->model() && r->model()->find_note(note.id);
            });
            if (region == available.end()) throw std::runtime_error("note_missing");
            MidiRegionTime time(**region);
            if (note.action == "update" &&
                (note.start < time.position || time.to_source(note.start + note.length) > std::numeric_limits<Beats>::max().to_ticks() ||
                 (time.source_start != 0 && note.start + note.length > time.position + time.length)))
                throw std::runtime_error("invalid_note_time");
            changes.push_back({*region, (*region)->model()->find_note(note.id), note, time.to_source(note.start)});
        } else {
            auto region = region_for_event(available, note.start, note.start + note.length, "invalid_note_time");
            auto local = MidiRegionTime(*region).to_source(note.start);
            changes.push_back({region, std::make_shared<Evoral::Note<Beats>>(note.channel, Beats::ticks(local),
                Beats::ticks(note.length), note.pitch, note.velocity), note, local});
        }
    }

    std::vector<std::shared_ptr<MidiRegion>> cc_regions;
    for (auto const& cc : ccs) cc_regions.push_back(region_for_event(available, cc.beat, cc.beat + 1, "invalid_cc"));
    MidiEditResult result;
    std::map<MidiRegion*, int64_t> lengths;
    auto extend = [&](auto const& region, int64_t source_end) {
        auto& length = lengths[region.get()];
        length = std::max(length, source_end - MidiRegionTime(*region).source_start);
    };

    std::set<MidiModel*> visited;
    for (auto const& region : available) {
        auto model = region->model();
        if (!model || !visited.insert(model.get()).second) continue;
        auto views = [&](auto pred) {
            return std::any_of(available.begin(), available.end(), [&](auto const& r) {
                return r->model() == model && pred(MidiRegionTime(*r));
            });
        };
        auto points = [&] {
            if (!range_replace || !has_cc) return;
            auto edit_lock = model->edit_lock();
            for (auto const& [parameter, control] : model->controls()) {
                if (parameter.type() != MidiCCAutomation || !control || !control->list()) continue;
                auto list = control->list();
                std::vector<std::pair<Temporal::timepos_t, double>> erase;
                for (auto const* point : *list) {
                    if (!point) continue;
                    auto tick = point->when.beats().to_ticks();
                    auto within = [&](auto const& time) { auto beat = time.to_timeline(tick); return beat >= start && beat < end; };
                    if (views([&](auto const& time) { return time.contains(tick) && within(time); }) &&
                        !views([&](auto const& time) { return time.contains(tick) && !within(time); }))
                        erase.emplace_back(point->when, point->value);
                }
                for (auto const& [when, value] : erase) list->erase(when, value);
                if (!erase.empty()) { model->set_edited(true); session.set_dirty(); }
            }
        };

        // Commit removals first so Ardour's overlap policy sees the remaining notes.
        std::vector<MidiModel::NotePtr> removals;
        if (range_replace && has_notes) {
            for (auto const& note : model->notes()) {
                auto first = note->time().to_ticks(), last = note->end_time().to_ticks();
                auto within = [&](auto const& time) {
                    return first >= time.source_start && last <= time.source_start + time.length &&
                           time.to_timeline(first) >= start && time.to_timeline(last) <= end;
                };
                if (views(within) && !views([&](auto const& time) {
                    int64_t a, b;
                    return time.project(first, last, a, b) && !within(time);
                })) removals.push_back(note);
            }
            if (!removals.empty()) {
                auto* command = model->new_note_diff_command("range replace remove");
                for (auto const& note : removals) command->remove(note);
                model->apply_diff_command_as_commit(session, command);
            }
        }

        std::unique_ptr<MidiModel::NoteDiffCommand> command(model->new_note_diff_command("midi edit"));
        std::vector<NoteChange const*> applied;
        for (auto const& change : changes) {
            if (change.region->model() != model) continue;
            auto const& n = change.input;
            auto const& note = change.note;
            if (n.action == "delete") command->remove(note);
            else if (n.action == "update") {
                command->change(note, MidiModel::NoteDiffCommand::NoteNumber, static_cast<uint8_t>(n.pitch));
                command->change(note, MidiModel::NoteDiffCommand::Velocity, static_cast<uint8_t>(n.velocity));
                command->change(note, MidiModel::NoteDiffCommand::StartTime, Beats::ticks(change.start));
                command->change(note, MidiModel::NoteDiffCommand::Length, Beats::ticks(n.length));
                if (n.channel_set) command->change(note, MidiModel::NoteDiffCommand::Channel, static_cast<uint8_t>(n.channel));
            } else {
                if (range_replace && model->insert_merge_policy() != InsertMergeRelax &&
                    std::any_of(model->notes().begin(), model->notes().end(), [&](auto const& existing) {
                        return existing->note() == n.pitch && existing->channel() == n.channel &&
                               existing->time() < note->end_time() && existing->end_time() > note->time();
                    })) continue;
                command->add(note);
            }
            applied.push_back(&change);
        }
        if (!applied.empty()) model->apply_diff_command_as_commit(session, command.release());
        std::set<MidiModel::NotePtr> remaining(model->notes().begin(), model->notes().end());
        std::set<MidiModel::NotePtr> removed;
        for (auto const& note : removals) if (!remaining.count(note)) removed.insert(note);
        std::set<MidiModel::NotePtr> updated;
        for (auto const* change : applied) {
            if (!remaining.count(change->note)) {
                if (change->input.action == "delete" || change->input.action == "update") removed.insert(change->note);
            } else if (change->input.action != "delete") {
                if (change->input.action == "update") updated.insert(change->note);
                else ++result.added;
                extend(change->region, change->note->end_time().to_ticks());
            }
        }
        result.updated += updated.size();
        result.removed += removed.size();
        points();
    }

    for (size_t i = 0; i < ccs.size(); ++i) {
        auto const& cc = ccs[i];
        auto const& region = cc_regions[i];
        auto model = region->model();
        auto edit_lock = model->edit_lock();
        MidiRegionTime time(*region);
        auto control = model->control(Evoral::Parameter(MidiCCAutomation, cc.channel, cc.controller), true);
        if (!control || !control->list()) throw std::runtime_error("midi_cc_control_missing");
        auto list = control->list();
        if (cc.controller >= 64 && cc.controller <= 69) list->set_interpolation(Evoral::ControlList::Discrete);
        const auto tick = time.to_source(cc.beat);
        auto when = Temporal::timepos_t(Beats::ticks(tick));
        auto existing = std::find_if(list->begin(), list->end(), [&](auto const* point) { return point->when == when; });
        if (existing != list->end()) list->modify(existing, when, cc.value);
        else if (list->empty()) list->add(when, cc.value, false, false);
        // Recording-style add() can move earlier equal-valued points or add guards.
        else list->editor_add(when, cc.value, false);
        if (!time.contains(tick)) extend(region, std::min(tick + Beats::PPQN / 4, std::numeric_limits<Beats>::max().to_ticks()));
        model->set_edited(true);
        session.set_dirty();
    }
    for (auto const& [region, length] : lengths)
        if (length > region->length().beats().to_ticks()) region->set_length(Temporal::timecnt_t(Beats::ticks(length)));
    result.notes_json = midi_regions_json(track);
    return result;
}

}
