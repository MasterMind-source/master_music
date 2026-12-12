local job = assert(os.getenv("MASTER_MUSIC_REAPER_JOB"))
local stems = assert(io.open(job .. "/stems.txt", "r"))
for file in stems:lines() do
  reaper.SetOnlyTrackSelected(reaper.GetTrack(0, reaper.CountTracks(0) - 1))
  reaper.SetEditCurPos(0, false, false)
  assert(reaper.InsertMedia(file, 1) > 0, "Could not import stem " .. file)
end
stems:close()

local out = assert(io.open(job .. "/import.tsv", "w"))
local function row(...)
  local values = { ... }
  for i, value in ipairs(values) do
    values[i] = type(value) == "number" and string.format("%.15g", value) or tostring(value)
  end
  out:write(table.concat(values, "\t"), "\n")
end
row("host", reaper.GetAppVersion())
for line in io.lines(job .. "/timeline-probes.txt") do
  local beat = assert(tonumber(line))
  local time = reaper.TimeMap2_QNToTime(0, beat)
  local num, den, bpm = reaper.TimeMap_GetTimeSigAtTime(0, time)
  row("grid", beat, time, num, den, bpm)
end
for i = 0, reaper.CountTracks(0) - 1 do
  local track = reaper.GetTrack(0, i)
  local _, name = reaper.GetTrackName(track)
  row("track", i, name)
  for j = 0, reaper.CountTrackMediaItems(track) - 1 do
    local item = reaper.GetTrackMediaItem(track, j)
    local take = reaper.GetActiveTake(item)
    if reaper.TakeIsMIDI(take) then
      local _, notes, ccs = reaper.MIDI_CountEvts(take)
      for n = 0, notes - 1 do
        local _, _, _, start, finish, _, pitch, velocity = reaper.MIDI_GetNote(take, n)
        row("note", i, pitch, reaper.MIDI_GetProjQNFromPPQPos(take, start),
          reaper.MIDI_GetProjQNFromPPQPos(take, finish), velocity)
      end
      for n = 0, ccs - 1 do
        local _, _, _, position, kind, _, controller, value = reaper.MIDI_GetCC(take, n)
        if kind == 176 and controller == 11 then
          row("cc11", i, reaper.MIDI_GetProjQNFromPPQPos(take, position), value)
        end
      end
    else
      local source = reaper.GetMediaItemTake_Source(take)
      row("stem", i, reaper.GetMediaSourceFileName(source), reaper.GetMediaSourceSampleRate(source),
        reaper.GetMediaItemInfo_Value(item, "D_POSITION"), reaper.GetMediaItemInfo_Value(item, "D_LENGTH"),
        reaper.GetMediaItemTakeInfo_Value(take, "D_STARTOFFS"), reaper.GetMediaItemTakeInfo_Value(take, "D_PLAYRATE"))
    end
  end
end
out:close()
reaper.Main_SaveProjectEx(0, job .. "/验证.rpp", 8)
reaper.Main_OnCommand(40004, 0)
