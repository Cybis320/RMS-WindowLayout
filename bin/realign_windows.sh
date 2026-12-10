#!/bin/bash
# Regenerate the layout and re-apply it: by restarting devilspie2 on X11, or
# through the GNOME Shell extension on Wayland (it reloads the layout file
# whenever it is rewritten).
# Can be run from desktop shortcut, command line, or the layout watcher.
# Usage: realign_windows.sh [chars_wide] [font_pixel_width]

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

# Regenerate the layout
"$SCRIPT_DIR/generate_layout.sh" "$@"

if [ "${XDG_SESSION_TYPE:-}" = wayland ]; then
    EXT_UUID="rms-window-layout@cybis320.github.io"
    if gnome-extensions info "$EXT_UUID" 2>/dev/null | grep -qE 'State: (ACTIVE|ENABLED)'; then
        echo "Layout re-applied by the RMS Window Layout extension."
    else
        echo "The RMS Window Layout extension is not running, so nothing moved." >&2
        echo "Run install.sh, then log out and back in." >&2
    fi
    exit 0
fi

# Restart devilspie2, apply twice to overcome window manager fighting placement
pkill devilspie2 2>/dev/null
sleep 0.5
devilspie2 &
disown
sleep 1.5

# Second pass — kill and restart so it re-applies to all existing windows
pkill devilspie2 2>/dev/null
sleep 0.5
devilspie2 &
disown

echo "devilspie2 restarted with new layout (applied twice)."
