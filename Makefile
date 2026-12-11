.DEFAULT_GOAL := build
.PHONY: help setup desktop start package desktop-ready build typecheck test doctor tui test-desktop

help:
	@printf '%s\n' \
		'make setup         安装依赖并构建运行资源' \
		'make desktop       启动桌面工作台（别名 make start）' \
		'make package       构建桌面安装包' \
		'make tui           启动终端工作台（可传 TUI_ARGS）' \
		'make doctor        检查本地环境' \
		'make build         构建引擎与集成层' \
		'make typecheck     检查集成层和 Agent Core 类型' \
		'make test          运行离线回归测试' \
		'make test-desktop  运行桌面测试' \
		'make help          显示常用命令'

setup:
	bash scripts/setup.sh

desktop-ready:
	@if { [ ! -x music_engine/target/release/music-engine ] && [ ! -x music_engine/target/release/music-engine.exe ]; } || \
		[ ! -f music_desktop/build/runtime/runtime-manifest.json ] || \
		[ ! -d music_integration/node_modules ] || \
		[ ! -d music_agent_core/node_modules ] || \
		[ ! -d music_desktop/node_modules ]; then \
		bash scripts/setup.sh; \
	fi

desktop: desktop-ready
	npm --prefix music_desktop start

start: desktop

package: desktop-ready
	npm --prefix music_desktop run make
	@printf '\n安装包位于 music_desktop/out/make/：\n'
	@find music_desktop/out/make -type f -exec bash -c '\
		for file do \
			case "$$file" in \
				*.deb) printf "  %s\n    安装：apt install %q\n" "$$file" "./$$file" ;; \
				*.rpm) printf "  %s\n    安装：dnf install %q\n" "$$file" "./$$file" ;; \
				*.zip) printf "  %s\n    解压：unzip %q\n" "$$file" "$$file" ;; \
				*.exe) printf "  %s\n    安装：在 Windows 中运行该安装程序。\n" "$$file" ;; \
			esac; \
		done' bash {} +

build:
	cd music_engine && cargo build --release --locked
	npm --prefix music_integration run build

typecheck:
	npm --prefix music_integration run typecheck
	npm --prefix music_agent_core run typecheck

test:
	bash scripts/test_all.sh

test-desktop:
	npm --prefix music_desktop run typecheck
	npm --prefix music_desktop run resources
	npm --prefix music_desktop test

doctor:
	bash scripts/doctor.sh

tui:
	bash music_agent_core/scripts/music_tui.sh $(TUI_ARGS)
