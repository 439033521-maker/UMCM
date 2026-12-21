#!/usr/bin/env bash
# UMCM V2.0 R2.1 S5 — Termux:Boot 可选启动脚本（§11.1）。
#
# 仅在用户自行安装 Termux:Boot 并按其要求首次打开、启用系统自启动后才会被调用。
# 调用的是同一个 `umcm start`（幂等），不新增守护进程、不做保活循环。
# 未安装 Termux:Boot 时，手机重启后需要打开 Termux 或点击快捷入口手动执行一次
# `umcm start`——本脚本不能宣称已实现系统开机自动运行。
set -euo pipefail

PREFIX="${UMCM_PREFIX:-$HOME/.umcm}"
DATA_ROOT="${UMCM_DATA_ROOT:-$HOME/.umcm-data}"
PORT="${UMCM_PORT:-8766}"

# 等待 Termux:Boot 环境就绪后启动；失败只记录，不重试循环。
sleep 5
exec node "$PREFIX/dist/src/runtime/cli-main.js" start --data-root "$DATA_ROOT" --port "$PORT"
