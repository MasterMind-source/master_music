.DEFAULT_GOAL := build
.PHONY: help setup desktop start package build typecheck test doctor tui test-desktop

help:
	@printf '%s\n' \
		'make setup         安装依赖并构建运行资源' \
		'make desktop       启动桌面工作台（别名 make start）' \
		'make package       构建桌面安装包' \
		'make tui           启动终端工作台（可传 TUI_ARGS）' \
		'make doctor        检查本地环境' \
		'make build         构建引擎与集成层' \
		'make typecheck     检查集成层、Agent Core 和桌面类型' \
		'make test          运行离线回归测试' \
		'make test-desktop  运行桌面测试' \
		'make help          显示常用命令'

setup:
	npm run setup

desktop:
	npm run desktop

start: desktop

package:
	npm run package

build:
	npm run build

typecheck:
	npm run typecheck

test:
	bash scripts/test_all.sh

test-desktop: export MUSIC_SINGLE_ELECTRON = 1
test-desktop:
	npm --prefix music_desktop run typecheck
	npm --prefix music_desktop run resources
	npm --prefix music_desktop test

doctor:
	npm run doctor

tui:
	bash music_agent_core/scripts/music_tui.sh $(TUI_ARGS)
