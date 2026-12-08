# Music Design Decision Record

- task_id: a07-long-run
- plan_version: 1
- record_owner: Agent Core

## Intent and audited assumptions

{
  "intent": "capability-aware staged orchestration",
  "assumptions": [
    "external effects only through integration-port",
    "technical_rendered is not human_listened"
  ]
}

## Musical concept and selection rationale

[
  "discover before planning and refresh before risky writes"
]

## Version evolution diff

"harmony: sfz unsupported; transparently downgraded to sf2.fluidr3_gm"

## Three-way evaluation

### fact

{
  "passed": true,
  "findings": [
    {
      "category": "fact",
      "code": "section_continuity",
      "passed": true,
      "message": "intro continuous"
    },
    {
      "category": "fact",
      "code": "section_continuity",
      "passed": true,
      "message": "build continuous"
    },
    {
      "category": "fact",
      "code": "section_continuity",
      "passed": true,
      "message": "release continuous"
    },
    {
      "category": "fact",
      "code": "section_bounds",
      "passed": true,
      "message": "sections within total bars"
    },
    {
      "category": "fact",
      "code": "required_tracks",
      "passed": true,
      "message": "required track present"
    },
    {
      "category": "fact",
      "code": "required_track_content",
      "passed": true,
      "message": "specified required tracks are non-empty"
    },
    {
      "category": "fact",
      "code": "pitch_range",
      "passed": true,
      "message": "pitch in MIDI range"
    },
    {
      "category": "fact",
      "code": "velocity_range",
      "passed": true,
      "message": "velocity in range"
    },
    {
      "category": "fact",
      "code": "note_time_bounds",
      "passed": true,
      "message": "note within planned timeline"
    },
    {
      "category": "fact",
      "code": "pitch_range",
      "passed": true,
      "message": "pitch in MIDI range"
    },
    {
      "category": "fact",
      "code": "velocity_range",
      "passed": true,
      "message": "velocity in range"
    },
    {
      "category": "fact",
      "code": "note_time_bounds",
      "passed": true,
      "message": "note within planned timeline"
    },
    {
      "category": "fact",
      "code": "pitch_range",
      "passed": true,
      "message": "pitch in MIDI range"
    },
    {
      "category": "fact",
      "code": "velocity_range",
      "passed": true,
      "message": "velocity in range"
    },
    {
      "category": "fact",
      "code": "note_time_bounds",
      "passed": true,
      "message": "note within planned timeline"
    },
    {
      "category": "fact",
      "code": "pitch_range",
      "passed": true,
      "message": "pitch in MIDI range"
    },
    {
      "category": "fact",
      "code": "velocity_range",
      "passed": true,
      "message": "velocity in range"
    },
    {
      "category": "fact",
      "code": "note_time_bounds",
      "passed": true,
      "message": "note within planned timeline"
    },
    {
      "category": "fact",
      "code": "pitch_range",
      "passed": true,
      "message": "pitch in MIDI range"
    },
    {
      "category": "fact",
      "code": "velocity_range",
      "passed": true,
      "message": "velocity in range"
    },
    {
      "category": "fact",
      "code": "note_time_bounds",
      "passed": true,
      "message": "note within planned timeline"
    },
    {
      "category": "fact",
      "code": "pitch_range",
      "passed": true,
      "message": "pitch in MIDI range"
    },
    {
      "category": "fact",
      "code": "velocity_range",
      "passed": true,
      "message": "velocity in range"
    },
    {
      "category": "fact",
      "code": "note_time_bounds",
      "passed": true,
      "message": "note within planned timeline"
    },
    {
      "category": "fact",
      "code": "tempo_time_consistency",
      "passed": true,
      "message": "tempo and time signature are positive and consistent"
    }
  ]
}

### heuristic (advisory only)

{
  "findings": [
    {
      "category": "heuristic",
      "code": "density_contrast",
      "passed": true,
      "message": "段落密度对比为启发式提示"
    }
  ]
}

### human_required

{
  "status": "unverified",
  "human_listened": false,
  "findings": [
    {
      "category": "human_required",
      "code": "audition_pending",
      "passed": false,
      "message": "人工试听尚未完成"
    }
  ]
}

## Artifact references

[
  "artifacts/a07-long-run-v1.wav"
]

## Capability degradations and refusal reasons

[
  "harmony: sfz unsupported; transparently downgraded to sf2.fluidr3_gm"
]

## Artifact ledger (technical evidence is separate from human listening)

[
  {
    "artifact_id": "a07-long-run:render:1",
    "relative_path": "artifacts/a07-long-run-v1.wav",
    "engine_session_id": "a07-session",
    "engine_revision": 29,
    "sha256": "f65ffc2da5b14c3c96f7371518b5bbf3bc8d5f28a9ac253cabe81c98be326ed2",
    "created_by": "Agent Core",
    "availability": "available",
    "technical_rendered": true,
    "human_listened": false
  }
]

## Evidence status

{
  "technical_rendered": "verified",
  "human_listened": "pending"
}
