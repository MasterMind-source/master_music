.PHONY: build typecheck test doctor tui

build:
	cd music_engine && cargo build --release --locked
	npm --prefix music_integration run build

typecheck:
	npm --prefix music_integration run typecheck
	npm --prefix music_agent_core run typecheck

test:
	bash scripts/test_all.sh

doctor:
	bash scripts/doctor.sh

tui:
	bash music_agent_core/scripts/music_tui.sh $(TUI_ARGS)
