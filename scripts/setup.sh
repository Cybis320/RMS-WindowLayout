#!/bin/bash
# setup.sh — deploy the RMS window-layout system on a station.
#
# Run through install.sh (the curl one-liner, or ./install.sh from a clone).
#
# What it does:
#   1. Installs dependencies (devilspie2, x11-utils, dconf-cli)
#      On a GNOME Wayland session devilspie2 cannot see any window; a GNOME
#      Shell extension shipped here does its job, and the watcher's, instead.
#   2. Imports the "StartCapture" gnome-terminal profile (fixed size/font)
#   3. Copies the layout scripts to ~/.config/devilspie2/
#   4. Installs autostart entries for devilspie2 and the layout watcher
#   5. Creates a "Realign Windows" desktop shortcut
#   6. Generates the initial layout and starts devilspie2 + the watcher
#      (Wayland: enables the extension, which loads at the next login)
#   7. Schedules the shared hourly cc-utils updater
#
# Re-running it is safe (idempotent): existing pieces are refreshed in place.
#
# Usage: ./install.sh [chars_wide] [font_pixel_width]
#   chars_wide       - terminal column count   (default 229)
#   font_pixel_width - pixel width per char     (default 6)

set -u

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CONFIG_DIR="$HOME/.config/devilspie2"
AUTOSTART_DIR="$HOME/.config/autostart"
DESKTOP_DIR="$HOME/Desktop"
PROFILE_NAME="StartCapture"
PROFILES_PATH="/org/gnome/terminal/legacy/profiles:"
EXT_UUID="rms-window-layout@cybis320.github.io"

WAYLAND=0
[ "${XDG_SESSION_TYPE:-}" = wayland ] && WAYLAND=1

echo "=== RMS Window Layout Installer ==="
echo ""

# ---------------------------------------------------------------------------
# 1. Dependencies
# ---------------------------------------------------------------------------
need=()
[ "$WAYLAND" = 1 ] || command -v devilspie2 >/dev/null 2>&1 || need+=(devilspie2)
command -v xprop      >/dev/null 2>&1 || need+=(x11-utils)
command -v xdpyinfo   >/dev/null 2>&1 || need+=(x11-utils)
command -v dconf      >/dev/null 2>&1 || need+=(dconf-cli)
# de-duplicate
if [ ${#need[@]} -gt 0 ]; then
    mapfile -t need < <(printf '%s\n' "${need[@]}" | sort -u)
    echo "Installing dependencies: ${need[*]}"
    sudo apt-get update -qq || true
    sudo apt-get install -y "${need[@]}"
else
    echo "All dependencies already present."
fi

mkdir -p "$CONFIG_DIR" "$AUTOSTART_DIR"

# ---------------------------------------------------------------------------
# 2. Import the gnome-terminal "StartCapture" profile
# ---------------------------------------------------------------------------
# Portable UUID: /proc is always present on Linux; uuidgen (uuid-runtime) is not.
gen_uuid() {
    if [ -r /proc/sys/kernel/random/uuid ]; then
        cat /proc/sys/kernel/random/uuid
    elif command -v uuidgen >/dev/null 2>&1; then
        uuidgen
    else
        echo ""   # signal failure to caller
    fi
}

# Find the UUID of an existing profile whose visible-name is $PROFILE_NAME (if any).
find_profile_uuid() {
    local uuid name
    while read -r uuid; do
        [ -z "$uuid" ] && continue
        name="$(dconf read "$PROFILES_PATH/:$uuid/visible-name" 2>/dev/null || true)"
        if [ "$name" = "'$PROFILE_NAME'" ]; then echo "$uuid"; return 0; fi
    done < <(dconf list "$PROFILES_PATH/" 2>/dev/null | sed -n 's#^:\(.*\)/$#\1#p')
    return 1
}

UUID_RE='[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'

# Render a dconf string array from UUID args:  a b c  ->  ['a', 'b', 'c']
render_list() {
    local out="" u
    for u in "$@"; do out="$out, '$u'"; done
    printf '[%s]' "${out#, }"
}

import_profile() {
    if ! command -v dconf >/dev/null 2>&1; then
        echo "  WARNING: dconf not available — terminal profile NOT imported." >&2
        return
    fi
    if ! command -v gnome-terminal >/dev/null 2>&1; then
        echo "  Note: gnome-terminal not installed — importing the profile anyway." >&2
    fi

    # UUIDs already in the profile list (empty on a machine where gnome-terminal
    # has never been configured).
    local existing
    existing="$(dconf read "$PROFILES_PATH/list" 2>/dev/null | grep -oE "$UUID_RE" || true)"

    # Ensure the StartCapture profile exists (create new, or refresh in place).
    local sc
    sc="$(find_profile_uuid || true)"
    if [ -z "$sc" ]; then
        sc="$(gen_uuid)"
        if [ -z "$sc" ]; then
            echo "  ERROR: could not generate a UUID — profile NOT imported." >&2
            echo "         Install 'uuid-runtime' and re-run." >&2
            return
        fi
        echo "  Creating terminal profile '$PROFILE_NAME' ($sc)."
    else
        echo "  Terminal profile '$PROFILE_NAME' already exists ($sc) — refreshing settings."
    fi
    dconf load "$PROFILES_PATH/:$sc/" < "$REPO_DIR/profiles/StartCapture.dconf"

    # StartCapture must NEVER be the default profile — that would force every
    # manually-opened terminal to 210x24. Find (or create) a separate default.
    local cur_default def="" u
    cur_default="$(dconf read "$PROFILES_PATH/default" 2>/dev/null | tr -d "\"'" || true)"
    if [ -n "$cur_default" ] && [ "$cur_default" != "$sc" ]; then
        def="$cur_default"                       # keep the existing default
    else
        for u in $existing; do                   # reuse any other existing profile
            [ "$u" != "$sc" ] && { def="$u"; break; }
        done
    fi
    if [ -z "$def" ]; then                        # none available — make a stock one
        def="$(gen_uuid)"
        dconf write "$PROFILES_PATH/:$def/visible-name" "'Default'"
        echo "  Created a stock 'Default' profile ($def) so StartCapture isn't the default."
    fi

    # Rebuild the list: default first, then other existing profiles, then
    # StartCapture — deduplicated.
    local -a order=()
    _add_uuid() { local x; for x in ${order[@]+"${order[@]}"}; do [ "$x" = "$1" ] && return; done; order+=("$1"); }
    _add_uuid "$def"
    for u in $existing; do _add_uuid "$u"; done
    _add_uuid "$sc"
    dconf write "$PROFILES_PATH/list" "$(render_list "${order[@]}")"

    # Point the default at the non-StartCapture profile if it's unset or, from a
    # prior broken install, currently pointing at StartCapture.
    if [ -z "$cur_default" ] || [ "$cur_default" = "$sc" ]; then
        dconf write "$PROFILES_PATH/default" "'$def'"
    fi

    # Verify: StartCapture is in the list AND is not the default.
    if dconf read "$PROFILES_PATH/list" | grep -q "$sc" \
       && [ "$(dconf read "$PROFILES_PATH/default" | tr -d "\"'")" != "$sc" ]; then
        echo "  Profile '$PROFILE_NAME' installed as a separate (non-default) profile."
    else
        echo "  ERROR: profile import did not take correctly." >&2
        echo "         Check: dconf read $PROFILES_PATH/list ; dconf read $PROFILES_PATH/default" >&2
    fi
}
echo "Importing terminal profile..."
import_profile

# ---------------------------------------------------------------------------
# 3-4. Layout scripts, the Realign launcher, and autostart entries
#      (devilspie2 daemon + layout watcher)
# ---------------------------------------------------------------------------
echo "Installing layout scripts to $CONFIG_DIR and autostart entries to $AUTOSTART_DIR..."
"$REPO_DIR/scripts/install-files.sh"

# ---------------------------------------------------------------------------
# 5. Desktop shortcut
# ---------------------------------------------------------------------------
if [ -d "$DESKTOP_DIR" ]; then
    ln -sf "$CONFIG_DIR/RealignWindows.desktop" "$DESKTOP_DIR/RealignWindows.desktop"
    # Mark trusted so GNOME launches it without the "Untrusted" prompt
    gio set "$DESKTOP_DIR/RealignWindows.desktop" metadata::trusted true 2>/dev/null || true
    echo "Desktop shortcut: $DESKTOP_DIR/RealignWindows.desktop"
fi

# ---------------------------------------------------------------------------
# 6. Generate layout and (re)start daemon + watcher
# ---------------------------------------------------------------------------
echo ""
echo "Generating initial layout..."
"$CONFIG_DIR/generate_layout.sh" "$@" || {
    echo "Layout generation failed (no station .desktop files yet?)." >&2
    echo "Set up your station autostart entries, then run install.sh again." >&2
}

if [ "$WAYLAND" = 1 ]; then
    if command -v gnome-shell >/dev/null 2>&1 && command -v gsettings >/dev/null 2>&1; then
        # Not `gnome-extensions enable`: it refuses an extension the running
        # shell has not discovered yet, which on Wayland is every new one.
        cur="$(gsettings get org.gnome.shell enabled-extensions)"
        case "$cur" in
            *"'$EXT_UUID'"*) ;;
            "@as []"|"[]")   gsettings set org.gnome.shell enabled-extensions "['$EXT_UUID']" ;;
            *)               gsettings set org.gnome.shell enabled-extensions "${cur%]}, '$EXT_UUID']" ;;
        esac
        if gnome-extensions info "$EXT_UUID" 2>/dev/null | grep -qE 'State: (ACTIVE|ENABLED)'; then
            echo "RMS Window Layout extension is running."
            EXT_NOTE="the extension is running; a new version of it takes effect at next login"
        else
            echo "RMS Window Layout extension installed and enabled."
            echo "  >>> Log out and back in (or reboot) to load it: a Wayland session"
            echo "  >>> only picks up a new extension at login."
            EXT_NOTE="LOG OUT AND BACK IN to load the extension"
        fi
    else
        echo "WARNING: this Wayland session is not GNOME Shell — windows cannot be placed here." >&2
        EXT_NOTE="not supported on this desktop"
    fi
elif [ -n "${DISPLAY:-}" ]; then
    echo "Starting devilspie2 and the layout watcher..."
    pkill devilspie2 2>/dev/null || true
    sleep 0.5
    devilspie2 >/dev/null 2>&1 &
    disown

    pkill -f rms-layout-watcher.sh 2>/dev/null || true
    sleep 0.5
    setsid "$CONFIG_DIR/rms-layout-watcher.sh" >/dev/null 2>&1 &
    disown
fi

# ---------------------------------------------------------------------------
# 7. Auto-update
# ---------------------------------------------------------------------------
CC_TOOL=window_layout
# shellcheck source=../cc-utils/lib.sh
. "$REPO_DIR/cc-utils/lib.sh"
cc_install_updater "$REPO_DIR/cc-utils"
cc_mark_applied "$REPO_DIR"

echo ""
echo "=== Installation complete ==="
if [ "$WAYLAND" = 1 ]; then
    echo "  • Wayland session: the RMS Window Layout GNOME Shell extension places"
    echo "    the windows as they open ($EXT_NOTE)."
else
    echo "  • devilspie2 and the layout watcher auto-start on login."
    echo "  • The watcher re-aligns windows after reboot or GRMSUpdater restarts."
fi
echo "  • Use the 'Realign Windows' desktop shortcut to re-apply manually."
echo "  • Watcher log: $CONFIG_DIR/watcher.log"
echo "  • Updates arrive hourly (cc-utils updater); a new watcher takes effect at next login."
