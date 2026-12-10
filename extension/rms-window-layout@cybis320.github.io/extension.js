// RMS Window Layout -- place windows by title on GNOME/Wayland.
//
// On Wayland no outside program can see or move another program's windows, so
// devilspie2 and the xprop watcher have nothing to work with. This runs inside
// the compositor instead and does both jobs: it reads the layout that
// generate_layout.sh writes (~/.config/rms-window-layout/layout.json) and
// applies it whenever a matching window appears, is renamed, or the layout
// file is rewritten (which is how "Realign Windows" triggers it).

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

// A new window is placed at once, then again after it has been mapped and
// sized by its own toolkit, and once more for programs that resize themselves
// late in their startup.
const APPLY_DELAYS_MS = [0, 1500, 10000];
const RELOAD_DEBOUNCE_MS = 300;

export default class RmsWindowLayout extends Extension {
    enable() {
        this._dir = GLib.build_filenamev([GLib.get_user_config_dir(), 'rms-window-layout']);
        GLib.mkdir_with_parents(this._dir, 0o755);
        this._layoutFile = Gio.File.new_for_path(GLib.build_filenamev([this._dir, 'layout.json']));

        this._positions = new Map();   // title -> [x, y, width, height]
        this._tracked = new Map();     // Meta.Window -> {signals, timers}
        this._reloadId = 0;

        this._writeScreenSize();
        this._monitorsId = Main.layoutManager.connect('monitors-changed',
            () => this._writeScreenSize());

        this._loadLayout();
        this._fileMonitor = this._layoutFile.monitor_file(Gio.FileMonitorFlags.NONE, null);
        this._fileMonitorId = this._fileMonitor.connect('changed', () => this._queueReload());

        this._createdId = global.display.connect('window-created',
            (_display, win) => this._track(win));
        for (const actor of global.get_window_actors())
            this._track(actor.meta_window);
    }

    disable() {
        if (this._reloadId) {
            GLib.source_remove(this._reloadId);
            this._reloadId = 0;
        }
        if (this._createdId) {
            global.display.disconnect(this._createdId);
            this._createdId = 0;
        }
        if (this._monitorsId) {
            Main.layoutManager.disconnect(this._monitorsId);
            this._monitorsId = 0;
        }
        if (this._fileMonitor) {
            this._fileMonitor.disconnect(this._fileMonitorId);
            this._fileMonitor.cancel();
            this._fileMonitor = null;
        }
        for (const win of [...this._tracked.keys()])
            this._untrack(win);
        this._tracked = null;
        this._positions = null;
        this._layoutFile = null;
    }

    // generate_layout.sh cannot ask a Wayland compositor for the screen size,
    // so leave it where the script can read it: "<width> <height>" of the
    // primary monitor, in the same logical pixels the layout is applied in.
    _writeScreenSize() {
        try {
            const geo = global.display.get_monitor_geometry(global.display.get_primary_monitor());
            GLib.file_set_contents(GLib.build_filenamev([this._dir, 'screen']),
                `${geo.width} ${geo.height}\n`);
        } catch (e) {
            console.warn(`RMS Window Layout: could not record the screen size: ${e.message}`);
        }
    }

    _loadLayout() {
        const positions = new Map();
        try {
            const [, bytes] = this._layoutFile.load_contents(null);
            const data = JSON.parse(new TextDecoder().decode(bytes));
            for (const [title, rect] of Object.entries(data.windows ?? {})) {
                if (Array.isArray(rect) && rect.length === 4 && rect.every(Number.isFinite))
                    positions.set(title, rect);
            }
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                // A half-written or broken file: keep the layout already loaded.
                console.warn(`RMS Window Layout: could not read ${this._layoutFile.get_path()}: ${e.message}`);
                return;
            }
        }
        this._positions = positions;
    }

    _queueReload() {
        if (this._reloadId)
            GLib.source_remove(this._reloadId);
        this._reloadId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RELOAD_DEBOUNCE_MS, () => {
            this._reloadId = 0;
            this._loadLayout();
            for (const win of this._tracked.keys())
                this._schedule(win);
            return GLib.SOURCE_REMOVE;
        });
    }

    _track(win) {
        if (!win || this._tracked.has(win) || win.get_window_type() !== Meta.WindowType.NORMAL)
            return;
        const signals = [
            win.connect('notify::title', () => this._schedule(win)),
            win.connect('unmanaged', () => this._untrack(win)),
        ];
        this._tracked.set(win, {signals, timers: new Set()});
        this._schedule(win);
    }

    _untrack(win) {
        const state = this._tracked.get(win);
        if (!state)
            return;
        for (const id of state.signals)
            win.disconnect(id);
        for (const id of state.timers)
            GLib.source_remove(id);
        this._tracked.delete(win);
    }

    _schedule(win) {
        const state = this._tracked.get(win);
        if (!state)
            return;
        for (const id of state.timers)
            GLib.source_remove(id);
        state.timers.clear();
        if (!this._positions.has(win.get_title()))
            return;
        for (const delay of APPLY_DELAYS_MS) {
            const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, delay, () => {
                state.timers.delete(id);
                this._apply(win);
                return GLib.SOURCE_REMOVE;
            });
            state.timers.add(id);
        }
    }

    _apply(win) {
        const rect = this._positions.get(win.get_title());
        if (!rect || win.is_fullscreen())
            return;
        // A maximized window ignores move and resize requests.
        if (win.is_maximized) {                       // GNOME 49 and later
            if (win.is_maximized())
                win.unmaximize();
        } else if (win.get_maximized()) {
            win.unmaximize(Meta.MaximizeFlags.BOTH);
        }
        const origin = global.display.get_monitor_geometry(global.display.get_primary_monitor());
        const [x, y, width, height] = rect;
        // Move first, on its own: a Wayland window that answers the resize
        // with a different size (a terminal has a minimum) would otherwise
        // stay where it was.
        win.move_frame(true, origin.x + x, origin.y + y);
        win.move_resize_frame(true, origin.x + x, origin.y + y, width, height);
    }
}
