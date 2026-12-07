#!/usr/bin/env bash
# Bubblewrap runner for a deepseek-offload job started with `--gpu`.
#
# The Harness's sandbox-local provider runs `<runnerCommand> <bwrap profile> --
# <command>`, and its profile mounts a fresh /dev that holds no GPU node. This
# runner keeps that profile unchanged and adds one `--dev-bind` per GPU device
# node that exists on the host, after the profile (so the fresh /dev cannot
# cover them) and before the first `--`. Vulkan ICD files and the driver
# libraries need no bind: the profile already mounts the host root read-only.
set -euo pipefail

binds=()
for node in /dev/nvidia[0-9]* /dev/nvidiactl /dev/nvidia-uvm /dev/nvidia-uvm-tools /dev/nvidia-modeset /dev/dri; do
  if [ -e "$node" ]; then binds+=(--dev-bind "$node" "$node"); fi
done

profile=()
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  profile+=("$1")
  shift
done

exec bwrap "${profile[@]}" "${binds[@]}" "$@"
