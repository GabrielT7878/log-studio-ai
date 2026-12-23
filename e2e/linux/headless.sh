#!/bin/bash
# Roda um comando numa tela invisível própria (mutter), sem tocar na sessão do usuário:
# nada aparece na tela e a área de transferência é outra. Uso: headless.sh comando...
set -e
dir=$(mktemp -d "${TMPDIR:-/tmp}/logstudio-tela.XXXXXX")
trap 'rm -rf "$dir"' EXIT
mkdir -m 700 "$dir/run"
# Barramento sem serviços: os portais do sistema não sobem aqui e travariam o início por 25 s.
cat > "$dir/bus.conf" <<XML
<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN" "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:dir=$dir/run</listen>
  <policy context="default">
    <allow send_destination="*"/>
    <allow receive_sender="*"/>
    <allow own="*"/>
  </policy>
</busconfig>
XML
export XDG_RUNTIME_DIR="$dir/run" NO_AT_BRIDGE=1 GTK_A11Y=none
unset DISPLAY WAYLAND_DISPLAY
dbus-run-session --config-file="$dir/bus.conf" -- \
  mutter --headless --virtual-monitor 1600x900 --wayland-display logstudio -- "$@" 2>"$dir/log" || {
  code=$?
  tail -n 20 "$dir/log" >&2
  exit $code
}
